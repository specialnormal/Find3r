import { expect, it } from "@effect/vitest"
import { Effect, Redacted, type Layer } from "effect"
import { describe } from "vitest"

import { Addressing, Provider } from "@/shared/config/remote.config"
import { RemoteId } from "@/shared/dto/remote.dto"

import { RemoteRepository } from "./remote.repository"

const setting = (id: string, name: string) => ({
  id: RemoteId.make(id),
  name,
  provider: Provider.MINIO,
  endpoint: "http://nas.local:9000",
  region: "us-east-1",
  addressing: Addressing.PATH,
  bucket: []
})
const credential = { accessKeyId: Redacted.make("key"), secretAccessKey: Redacted.make("secret") }
const first = setting("0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11", "NAS")
const second = setting("1b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11", "Backup")

/** What every `RemoteRepository` must do. The layer must start empty with an unlocked vault. */
export const RemoteSuite = <E>(name: string, layer: Layer.Layer<RemoteRepository, E>) =>
  describe(`${name} remote repository`, () => {
    it.effect("saves, lists by name, connects and removes", () =>
      Effect.gen(function* () {
        const remote = yield* RemoteRepository
        yield* remote.save(first, credential)
        yield* remote.save(second)
        expect(yield* remote.list).toMatchObject([
          { _tag: "Ready", setting: { name: "Backup" }, hasSecret: false },
          { _tag: "Ready", setting: { name: "NAS" }, hasSecret: true }
        ])
        const connection = yield* remote.connect(first.id)
        expect(connection).toMatchObject({ remoteId: first.id, endpoint: first.endpoint, region: "us-east-1" })
        expect(Redacted.value(connection.credential.secretAccessKey)).toBe("secret")
        expect((yield* Effect.flip(remote.connect(second.id)))._tag).toBe("RemoteInvalid")
        yield* remote.remove(first.id)
        expect((yield* Effect.flip(remote.find(first.id)))._tag).toBe("RemoteNotFound")
        expect((yield* Effect.flip(remote.remove(first.id)))._tag).toBe("RemoteNotFound")
      }).pipe(Effect.provide(layer))
    )

    it.effect("keeps the stored credential when a save brings none", () =>
      Effect.gen(function* () {
        const remote = yield* RemoteRepository
        yield* remote.save(first, credential)
        yield* remote.save({ ...first, name: "Renamed" })
        expect(yield* remote.find(first.id)).toMatchObject({ setting: { name: "Renamed" }, hasSecret: true })
        expect(Redacted.value((yield* remote.connect(first.id)).credential.accessKeyId)).toBe("key")
      }).pipe(Effect.provide(layer))
    )
  })
