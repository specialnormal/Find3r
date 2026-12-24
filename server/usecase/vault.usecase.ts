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
 * - What a version before 0.4 left is moved with its own key. A key in the system's password store is read once and then
 *   lies in the data directory. If the system refuses, nothing has changed. Without remotes it is not even asked.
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
      // The password store is no choice any more, but the key of an older version may be in it.
      const known = source === KeySourceName.KEYCHAIN || vault.supported.includes(source)
      if (!known) return yield* absent(source)
      const key = yield* vault.readKey(source)
      return Option.isSome(key) ? key.value : yield* absent(source)
    })

    /** Another configured key is not used, but one that is no key at all means the operator made a mistake. */
    const inspect = Effect.fnUntraced(function* (record: VaultRecord) {
      for (const source of configured.filter((value) => value !== record.source)) {
        const other = yield* Effect.result(vault.readKey(source))
        if (Result.isFailure(other) && other.failure.reason === StateReason.KEY_INVALID) return yield* other.failure
      }
    })

    /** The recorded source, checked against the recorded fingerprint. Nothing here creates or switches a key. */
    const recall = Effect.fnUntraced(function* (record: VaultRecord) {
      yield* inspect(record)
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

    /** The key of an older version, in a place where it may stay. */
    const moveKey = Effect.fnUntraced(function* (record: VaultRecord) {
      if (record.source !== KeySourceName.KEYCHAIN) return { ...record, key: yield* recall(record) }
      yield* inspect(record)
      // An earlier start may have stopped after it kept the key. Then nobody is asked a second time.
      const kept = yield* Effect.option(vault.readKey(KeySourceName.DATA_FILE))
      const mine = Option.getOrUndefined(Option.flatten(kept))
      const isKept = mine !== undefined && (yield* vault.fingerprint(mine)) === record.fingerprint
      const key = isKept ? mine : yield* recall(record)
      if (!isKept) yield* vault.keepKey(key)
      return { ...record, key, source: KeySourceName.DATA_FILE, warning: [AppWarning.KEY_BESIDE_DATA] }
    })

    const takeOver = Effect.fnUntraced(function* (former: VaultRecord) {
      // Nothing is sealed with a key in the password store that no remote uses, so nobody has to be asked for it.
      const idle = former.source === KeySourceName.KEYCHAIN && !(yield* vault.hasCiphertext)
      const { key, source, warning } = idle ? yield* choose : yield* moveKey(former)
      yield* vault.unlock(key)
      yield* vault.adopt({ version: 1, source, fingerprint: yield* vault.fingerprint(key), warning })
      return { source, key, warning }
    })

    const resume = Effect.fnUntraced(function* (record: VaultRecord) {
      const key = yield* recall(record)
      yield* vault.tidy
      return { ...record, key }
    })

    const open = Effect.gen(function* () {
      const record = yield* vault.record
      const former = Option.isSome(record) ? Option.none() : yield* vault.former
      const { key, source, warning } = Option.isSome(record)
        ? yield* resume(record.value)
        : Option.isSome(former)
          ? yield* takeOver(former.value)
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
