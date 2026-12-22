import { Effect, Layer, Option } from "effect"

import { RemoteReason } from "@/shared/config/error.config"
import { RemoteInvalid, RemoteNotFound } from "@/shared/dto/error.dto"
import type { Credential, RemoteDraft, RemoteId, RemoteSetting } from "@/shared/dto/remote.dto"

import { RemoteRecord, RemoteRepository } from "./remote.repository"

export interface RemoteMemoryOption {
  readonly remote?: ReadonlyArray<RemoteDraft>
  /** Ids whose documents cannot be read. */
  readonly broken?: ReadonlyArray<RemoteId>
}

interface Entry {
  readonly setting: RemoteSetting
  readonly credential: Option.Option<Credential>
}

export const RemoteMemoryFrom = ({ broken = [], remote = [] }: RemoteMemoryOption) =>
  Layer.sync(RemoteRepository, () => {
    const store = new Map<RemoteId, Entry | null>([
      ...broken.map((id) => [id, null] as const),
      ...remote.map(
        ({ credential, setting }) => [setting.id, { setting, credential: Option.fromUndefinedOr(credential) }] as const
      )
    ])
    const toRecord = (remoteId: RemoteId, entry: Entry | null) =>
      entry
        ? RemoteRecord.Ready({ setting: entry.setting, hasSecret: Option.isSome(entry.credential) })
        : RemoteRecord.Broken({ remoteId, detail: "The document cannot be read." })
    const find = (remoteId: RemoteId) =>
      Effect.suspend(() => {
        const entry = store.get(remoteId)
        return entry === undefined ? new RemoteNotFound({ remoteId }) : Effect.succeed(entry)
      })
    const unusable = (detail: string) => new RemoteInvalid({ reason: RemoteReason.BROKEN, detail })

    return RemoteRepository.of({
      list: Effect.sync(() => {
        const rank = (record: RemoteRecord) => (record._tag === "Ready" ? `0${record.setting.name}` : "1")
        return Array.from(store, ([id, entry]) => toRecord(id, entry)).sort((left, right) =>
          rank(left).localeCompare(rank(right))
        )
      }),
      find: (remoteId) => Effect.map(find(remoteId), (entry) => toRecord(remoteId, entry)),
      connect: (remoteId) =>
        Effect.gen(function* () {
          const entry = yield* find(remoteId)
          if (!entry) return yield* unusable("The document cannot be read.")
          if (Option.isNone(entry.credential)) return yield* unusable("The remote has no credential.")
          const { addressing, endpoint, provider, region } = entry.setting
          return { remoteId, provider, endpoint, region, addressing, credential: entry.credential.value }
        }),
      save: (setting, credential) =>
        Effect.suspend(() => {
          const old = store.get(setting.id)
          if (old === null) return Effect.fail(unusable("A broken document is never overwritten."))
          const kept = Option.fromUndefinedOr(credential).pipe(
            Option.orElse(() => old?.credential ?? Option.none<Credential>())
          )
          const entry = { setting, credential: kept }
          store.set(setting.id, entry)
          return Effect.succeed(toRecord(setting.id, entry))
        }),
      remove: (remoteId) => Effect.map(find(remoteId), () => void store.delete(remoteId))
    })
  })

export const RemoteMemoryLayer = RemoteMemoryFrom({})
