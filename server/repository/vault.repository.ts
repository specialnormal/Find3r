import { Context, Effect, Layer, Option, Schema, type Redacted } from "effect"

import { AppWarning, DataPath, KeySourceName } from "@/shared/config/app.config"
import { StateReason } from "@/shared/config/error.config"
import { StateError } from "@/shared/dto/error.dto"

import { File } from "../adapter/file.adapter"
import { KeySource } from "../adapter/key.adapter"
import { Vault } from "../adapter/vault.adapter"
import { FileToState, KeyToState, VaultToState } from "./state.mapper"

/** `DATA_DIR/vault.json`: which key protects this directory. Written once, at first setup. */
export const VaultRecord = Schema.Struct({
  version: Schema.tag(1),
  source: Schema.Enum(KeySourceName),
  fingerprint: Schema.NonEmptyString,
  /** Warnings that stay true for this directory, such as a Keychain fallback. */
  warning: Schema.Array(Schema.Enum(AppWarning))
})
export interface VaultRecord extends Schema.Schema.Type<typeof VaultRecord> {}

/** Everything `vault.usecase.ts` needs to choose a key. It applies no rule of its own. */
export interface VaultRepositoryInterface {
  readonly supported: ReadonlyArray<KeySourceName>
  /** An unreadable record fails with `corrupt`. It never counts as absent. */
  readonly record: Effect.Effect<Option.Option<VaultRecord>, StateError>
  /** Fails when a record exists. */
  readonly saveRecord: (record: VaultRecord) => Effect.Effect<void, StateError>
  /** Whether any remote document exists. Broken documents count. */
  readonly hasCiphertext: Effect.Effect<boolean, StateError>
  /** Fails with `key-invalid` or `key-unavailable`. */
  readonly readKey: (source: KeySourceName) => Effect.Effect<Option.Option<Redacted.Redacted<Uint8Array>>, StateError>
  readonly createKey: (source: KeySourceName) => Effect.Effect<Redacted.Redacted<Uint8Array>, StateError>
  readonly fingerprint: (key: Redacted.Redacted<Uint8Array>) => Effect.Effect<string, StateError>
  readonly unlock: (key: Redacted.Redacted<Uint8Array>) => Effect.Effect<void, StateError>
}

export class VaultRepository extends Context.Service<VaultRepository, VaultRepositoryInterface>()(
  "find3r/VaultRepository"
) {}

const RecordText = Schema.fromJsonString(VaultRecord, { space: 2 })
const corrupt = () => new StateError({ reason: StateReason.CORRUPT, detail: `${DataPath.VAULT} cannot be read.` })

export const VaultRepositoryLayer = Layer.effect(
  VaultRepository,
  Effect.gen(function* () {
    const file = yield* File
    const key = yield* KeySource
    const vault = yield* Vault

    return VaultRepository.of({
      supported: key.supported,
      record: Effect.gen(function* () {
        const text = yield* Effect.mapError(file.read(DataPath.VAULT), FileToState)
        if (Option.isNone(text)) return Option.none()
        return Option.some(yield* Effect.mapError(Schema.decodeEffect(RecordText)(text.value), corrupt))
      }),
      saveRecord: Effect.fn("VaultRepository.saveRecord")(function* (record) {
        const text = yield* Effect.orDie(Schema.encodeEffect(RecordText)(record))
        yield* Effect.mapError(file.create(DataPath.VAULT, text), FileToState)
      }),
      // Wider than what `RemoteRepository` lists: a renamed document is still ciphertext that needs its key.
      hasCiphertext: Effect.map(Effect.mapError(file.list(DataPath.REMOTE), FileToState), (name) =>
        name.some((value) => value.endsWith(".json"))
      ),
      readKey: (source) => Effect.mapError(key.read(source), KeyToState),
      createKey: (source) => Effect.mapError(key.create(source), KeyToState),
      fingerprint: (value) => Effect.mapError(vault.fingerprint(value), VaultToState),
      unlock: (value) => Effect.mapError(vault.unlock(value), VaultToState)
    })
  })
)
