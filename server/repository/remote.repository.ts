import { Context, Data, Effect, Layer, Option, Redacted, Result, Schema } from "effect"

import { DataPath } from "@/shared/config/app.config"
import { RemoteReason } from "@/shared/config/error.config"
import { RemoteInvalid, RemoteNotFound, type StateError } from "@/shared/dto/error.dto"
import type { Credential, RemoteId, RemoteSetting } from "@/shared/dto/remote.dto"

import { File } from "../adapter/file.adapter"
import { Vault, VaultReason, type Sealed } from "../adapter/vault.adapter"
import type { Connection } from "../entity/connection.entity"
import { CredentialText, FileRemote, RemoteFile, RemoteText, SealContext, type RemoteDocument } from "./remote.mapper"
import { FileToState, VaultToState } from "./state.mapper"

export type RemoteRecord = Data.TaggedEnum<{
  Ready: { readonly setting: RemoteSetting; readonly hasSecret: boolean }
  /** The document exists but cannot be decoded. `detail` never quotes it. */
  Broken: { readonly remoteId: RemoteId; readonly detail: string }
}>
export const RemoteRecord = Data.taggedEnum<RemoteRecord>()

/**
 * Remotes in `DATA_DIR/remote/<id>.json`, with credentials sealed by the vault. The vault must be unlocked.
 * The seal is bound to the remote's id and endpoint, so a credential cannot be moved to another server by
 * editing the file.
 */
export interface RemoteRepositoryInterface {
  /** Every document, sorted by name with broken ones last. */
  readonly list: Effect.Effect<ReadonlyArray<RemoteRecord>, StateError>
  readonly find: (remoteId: RemoteId) => Effect.Effect<RemoteRecord, RemoteNotFound | StateError>
  /** Opens the sealed credential. A broken document or a failed seal is `RemoteInvalid` with `broken`. */
  readonly connect: (remoteId: RemoteId) => Effect.Effect<Connection, RemoteNotFound | RemoteInvalid | StateError>
  /**
   * Stores the remote durably. Without `credential` the sealed one is kept, and the caller must have checked
   * that endpoint, region and addressing are unchanged. Refuses to overwrite a broken document.
   */
  readonly save: (
    setting: RemoteSetting,
    credential?: Credential
  ) => Effect.Effect<RemoteRecord, RemoteInvalid | StateError>
  /** Also removes a broken document. */
  readonly remove: (remoteId: RemoteId) => Effect.Effect<void, RemoteNotFound | StateError>
}

export class RemoteRepository extends Context.Service<RemoteRepository, RemoteRepositoryInterface>()(
  "find3r/RemoteRepository"
) {}

/** One document after decoding and unsealing. */
type Stored = Data.TaggedEnum<{
  Whole: { readonly document: RemoteDocument; readonly credential: Option.Option<Credential> }
  Damaged: { readonly detail: string }
}>
const Stored = Data.taggedEnum<Stored>()

const Damage = {
  READ: "The document cannot be read.",
  DECODE: "The document is damaged or was written by a newer version.",
  ID: "The document belongs to another remote.",
  SEAL: "The credential was altered or sealed for another remote or endpoint."
} as const

const damaged = (detail: string) => Option.some(Stored.Damaged({ detail }))
const invalid = (reason: RemoteReason, detail: string) => new RemoteInvalid({ reason, detail })

export const RemoteLayer = Layer.effect(
  RemoteRepository,
  Effect.gen(function* () {
    const file = yield* File
    const vault = yield* Vault

    /** None when the credential does not open. A locked vault is the server's fault, not the document's. */
    const unseal = Effect.fnUntraced(function* (sealed: Sealed, setting: RemoteSetting) {
      const text = yield* Effect.result(vault.open(sealed, SealContext(setting)))
      if (Result.isSuccess(text)) return Schema.decodeOption(CredentialText)(Redacted.value(text.success))
      if (text.failure.reason !== VaultReason.REJECTED) return yield* VaultToState(text.failure)
      return Option.none<Credential>()
    })

    /** One unreadable document must not hide the others, so a failed read is damage as well. */
    const load = Effect.fnUntraced(function* (remoteId: RemoteId) {
      const text = yield* Effect.option(file.read(RemoteFile(remoteId)))
      if (Option.isNone(text)) return damaged(Damage.READ)
      if (Option.isNone(text.value)) return Option.none<Stored>()
      const document = Schema.decodeOption(RemoteText)(text.value.value)
      if (Option.isNone(document)) return damaged(Damage.DECODE)
      const { credential: sealed, setting } = document.value
      if (setting.id !== remoteId) return damaged(Damage.ID)
      if (!sealed) return Option.some(Stored.Whole({ document: document.value, credential: Option.none() }))
      const credential = yield* unseal(sealed, setting)
      return Option.isNone(credential)
        ? damaged(Damage.SEAL)
        : Option.some(Stored.Whole({ document: document.value, credential }))
    })

    const get = Effect.fnUntraced(function* (remoteId: RemoteId) {
      const found = yield* load(remoteId)
      return Option.isSome(found) ? found.value : yield* new RemoteNotFound({ remoteId })
    })

    const toRecord = (remoteId: RemoteId) =>
      Stored.$match({
        Whole: ({ credential, document }) =>
          RemoteRecord.Ready({ setting: document.setting, hasSecret: Option.isSome(credential) }),
        Damaged: ({ detail }) => RemoteRecord.Broken({ remoteId, detail })
      })

    const rank = (record: RemoteRecord) => (record._tag === "Ready" ? `0${record.setting.name}` : `1${record.remoteId}`)

    /** The sealed credential for `setting`: a new one, or the stored one while it still fits. */
    const sealFor = Effect.fnUntraced(function* (
      setting: RemoteSetting,
      old: Option.Option<Stored>,
      credential?: Credential
    ) {
      if (credential) {
        const text = yield* Effect.orDie(Schema.encodeEffect(CredentialText)(credential))
        return yield* Effect.mapError(vault.seal(Redacted.make(text), SealContext(setting)), VaultToState)
      }
      if (Option.isNone(old) || old.value._tag === "Damaged" || !old.value.document.credential) return null
      // The seal would no longer open. Sealing it again is what the binding exists to prevent.
      if (SealContext(old.value.document.setting) !== SealContext(setting)) {
        return yield* invalid(RemoteReason.SECRET_REQUIRED, "The endpoint changed. Enter the credential again.")
      }
      return old.value.document.credential
    })

    return RemoteRepository.of({
      list: Effect.gen(function* () {
        const name = yield* Effect.mapError(file.list(DataPath.REMOTE), FileToState)
        const record = yield* Effect.forEach(
          name.flatMap((value) => Option.toArray(FileRemote(value))),
          (remoteId) => Effect.map(load(remoteId), Option.map(toRecord(remoteId))),
          { concurrency: 8 }
        )
        return record
          .flatMap((value) => Option.toArray(value))
          .sort((left, right) => rank(left).localeCompare(rank(right)))
      }),
      find: Effect.fn("RemoteRepository.find")(function* (remoteId) {
        return toRecord(remoteId)(yield* get(remoteId))
      }),
      connect: Effect.fn("RemoteRepository.connect")(function* (remoteId) {
        const found = yield* get(remoteId)
        if (found._tag === "Damaged") return yield* invalid(RemoteReason.BROKEN, found.detail)
        if (Option.isNone(found.credential)) {
          return yield* invalid(RemoteReason.BROKEN, "The remote has no credential.")
        }
        const { addressing, endpoint, provider, region } = found.document.setting
        return { remoteId, provider, endpoint, region, addressing, credential: found.credential.value }
      }),
      save: Effect.fn("RemoteRepository.save")(function* (setting, credential) {
        const old = yield* load(setting.id)
        if (Option.isSome(old) && old.value._tag === "Damaged") {
          return yield* invalid(RemoteReason.BROKEN, "A broken document is never overwritten. Remove it first.")
        }
        const sealed = yield* sealFor(setting, old, credential)
        const text = yield* Effect.orDie(Schema.encodeEffect(RemoteText)({ version: 1, setting, credential: sealed }))
        yield* Effect.mapError(file.write(RemoteFile(setting.id), text), FileToState)
        return RemoteRecord.Ready({ setting, hasSecret: sealed !== null })
      }),
      remove: Effect.fn("RemoteRepository.remove")(function* (remoteId) {
        yield* get(remoteId)
        yield* Effect.mapError(file.remove(RemoteFile(remoteId)), FileToState)
      })
    })
  })
)
