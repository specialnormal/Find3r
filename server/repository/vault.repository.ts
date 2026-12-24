import { Context, Effect, Layer, Option, Redacted, Schema } from "effect"
import { SecureRandom } from "effect/crypto"

import { AppWarning, DataPath, KeySourceName } from "@/shared/config/app.config"
import { StateReason } from "@/shared/config/error.config"
import { StateError } from "@/shared/dto/error.dto"

import { File } from "../adapter/file.adapter"
import { KeySource } from "../adapter/key.adapter"
import { Store, type StoreRow } from "../adapter/store.adapter"
import { Vault } from "../adapter/vault.adapter"
import { DocumentContext, FileRemote, FormerToText, IsRemoteFile, RemoteFile, SealedText } from "./remote.mapper"
import { FileToState, KeyToState, StoreToState, VaultToState } from "./state.mapper"

/** Which key protects this directory. Written once, at first setup. */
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
  /** The record of a version before 0.4, also after `adopt` has stopped that version but before it was done. */
  readonly former: Effect.Effect<Option.Option<VaultRecord>, StateError>
  /** Fails when a record exists. */
  readonly saveRecord: (record: VaultRecord) => Effect.Effect<void, StateError>
  /** Whether any remote document exists, in the database or from before it. Broken documents count. */
  readonly hasCiphertext: Effect.Effect<boolean, StateError>
  /** Fails with `key-invalid` or `key-unavailable`. */
  readonly readKey: (source: KeySourceName) => Effect.Effect<Option.Option<Redacted.Redacted<Uint8Array>>, StateError>
  readonly createKey: (source: KeySourceName) => Effect.Effect<Redacted.Redacted<Uint8Array>, StateError>
  /** Puts a key from elsewhere into the data directory, which must hold no other one. */
  readonly keepKey: (key: Redacted.Redacted<Uint8Array>) => Effect.Effect<void, StateError>
  readonly fingerprint: (key: Redacted.Redacted<Uint8Array>) => Effect.Effect<string, StateError>
  readonly unlock: (key: Redacted.Redacted<Uint8Array>) => Effect.Effect<void, StateError>
  /**
   * Moves what a version before 0.4 left into the database, together with `record`, and reads it back before anything is
   * deleted. It stops that version first, since what it changed later would be lost. The vault must be unlocked.
   */
  readonly adopt: (record: VaultRecord) => Effect.Effect<void, StateError>
  /** Deletes what `adopt` has moved, also when an earlier start stopped before it could. */
  readonly tidy: Effect.Effect<void, StateError>
}

export class VaultRepository extends Context.Service<VaultRepository, VaultRepositoryInterface>()(
  "find3r/VaultRepository"
) {}

const RecordText = Schema.fromJsonString(VaultRecord)
/**
 * An older version takes this for a damaged record and stops. Without it, it would start empty and lose the way back.
 * `former` is the record it replaced, by which a move that stopped half way goes on.
 */
const Moved = Schema.fromJsonString(
  Schema.Struct({ version: Schema.tag(2), moved: Schema.String, former: Schema.optionalKey(VaultRecord) }),
  { space: 2 }
)
export const MovedText = Schema.encodeSync(Moved)({ version: 2, moved: DataPath.STORE })
export const IsMoved = (text: string) => Option.isSome(Schema.decodeOption(Moved)(text))
const corrupt = (name: DataPath) => () =>
  new StateError({ reason: StateReason.CORRUPT, detail: `${name} cannot be read.` })

export const VaultRepositoryLayer = Layer.effect(
  VaultRepository,
  Effect.gen(function* () {
    const file = yield* File
    const store = yield* Store
    const key = yield* KeySource
    const vault = yield* Vault
    const random = yield* SecureRandom.SecureRandom

    const formerName = Effect.mapError(file.list(DataPath.REMOTE), FileToState)
    const former = Effect.gen(function* () {
      const text = yield* Effect.mapError(file.read(DataPath.VAULT), FileToState)
      if (Option.isNone(text)) return Option.none()
      const mark = Schema.decodeOption(Moved)(text.value)
      if (Option.isSome(mark)) return Option.fromUndefinedOr(mark.value.former)
      return Option.some(yield* Effect.mapError(Schema.decodeEffect(RecordText)(text.value), corrupt(DataPath.VAULT)))
    })
    const list = Effect.mapError(store.list, StoreToState)

    /**
     * The former documents as rows. A damaged one goes along as it is. One that cannot be read stops the move, because it
     * may be whole, and nobody would look for it again.
     */
    const gather = Effect.gen(function* () {
      const row: StoreRow[] = []
      for (const id of (yield* formerName).flatMap((name) => Option.toArray(FileRemote(name)))) {
        const text = yield* Effect.mapError(file.read(RemoteFile(id)), FileToState)
        if (Option.isNone(text)) continue
        const plain = FormerToText(text.value, yield* random.uuidV4())
        const box = yield* Effect.mapError(vault.seal(Redacted.make(plain), DocumentContext(id)), VaultToState)
        row.push({ id, sealed: yield* Effect.orDie(Schema.encodeEffect(SealedText)(box)) })
      }
      return row
    })

    const tidy = Effect.gen(function* () {
      const moved = new Set(yield* list)
      for (const name of yield* formerName) {
        const id = FileRemote(name)
        if (Option.isSome(id) && moved.has(id.value)) {
          yield* Effect.mapError(file.remove(RemoteFile(id.value)), FileToState)
        }
      }
    })

    return VaultRepository.of({
      supported: key.supported,
      record: Effect.gen(function* () {
        const text = yield* Effect.mapError(store.record, StoreToState)
        if (Option.isNone(text)) return Option.none()
        return Option.some(yield* Effect.mapError(Schema.decodeEffect(RecordText)(text.value), corrupt(DataPath.STORE)))
      }),
      former,
      saveRecord: Effect.fn("VaultRepository.saveRecord")(function* (record) {
        const text = yield* Effect.orDie(Schema.encodeEffect(RecordText)(record))
        yield* Effect.mapError(store.begin(text, []), StoreToState)
      }),
      // Wider than what `RemoteRepository` lists: a renamed document is still ciphertext that needs its key.
      hasCiphertext: Effect.gen(function* () {
        return (yield* list).length > 0 || (yield* formerName).some(IsRemoteFile)
      }),
      readKey: (source) => Effect.mapError(key.read(source), KeyToState),
      createKey: (source) => Effect.mapError(key.create(source), KeyToState),
      keepKey: (value) => Effect.mapError(key.keep(value), KeyToState),
      fingerprint: (value) => Effect.mapError(vault.fingerprint(value), VaultToState),
      unlock: (value) => Effect.mapError(vault.unlock(value), VaultToState),
      adopt: Effect.fn("VaultRepository.adopt")(function* (record) {
        const row = yield* gather
        const text = yield* Effect.orDie(Schema.encodeEffect(RecordText)(record))
        const old = yield* former
        if (Option.isSome(old)) {
          const mark = Schema.encodeEffect(Moved)({ version: 2, moved: DataPath.STORE, former: old.value })
          yield* Effect.mapError(file.write(DataPath.VAULT, yield* Effect.orDie(mark)), FileToState)
        }
        yield* Effect.mapError(store.begin(text, row), StoreToState)
        for (const { id, sealed } of row) {
          const found = yield* Effect.mapError(store.read(id), StoreToState)
          if (!Option.contains(found, sealed)) return yield* corrupt(DataPath.STORE)()
        }
        yield* tidy
      }),
      tidy
    })
  })
)
