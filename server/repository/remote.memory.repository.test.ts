import { expect, it } from "@effect/vitest"
import { Effect, Redacted } from "effect"

import { Addressing, Provider } from "@/shared/config/remote.config"
import { RemoteId } from "@/shared/dto/remote.dto"

import { RemoteMemoryFrom, RemoteMemoryLayer } from "./remote.memory.repository"
import { RemoteRepository } from "./remote.repository"
import { RemoteSuite } from "./remote.suite.repository"

RemoteSuite("memory", RemoteMemoryLayer)

const id = RemoteId.make("0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11")
const broken = RemoteId.make("2b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11")
const setting = {
  id,
  name: "Zebra",
  provider: Provider.CUSTOM,
  endpoint: "https://a.test",
  region: "auto",
  addressing: Addressing.PATH,
  bucket: []
}
const credential = { accessKeyId: Redacted.make("key"), secretAccessKey: Redacted.make("secret") }

it.effect("shows a broken document last and only lets it be removed", () =>
  Effect.gen(function* () {
    const remote = yield* RemoteRepository
    expect((yield* remote.list).map((record) => record._tag)).toEqual(["Ready", "Broken"])
    expect(yield* Effect.flip(remote.connect(broken))).toMatchObject({ _tag: "RemoteInvalid", reason: "broken" })
    const save = remote.save({ ...setting, id: broken }, credential)
    expect(yield* Effect.flip(save)).toMatchObject({ reason: "broken" })
    yield* remote.remove(broken)
    expect(yield* remote.list).toHaveLength(1)
  }).pipe(Effect.provide(RemoteMemoryFrom({ remote: [{ setting, credential }], broken: [broken] })))
)
