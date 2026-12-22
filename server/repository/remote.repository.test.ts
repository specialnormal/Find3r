import { expect, it } from "@effect/vitest"
import { Effect, Layer, Redacted } from "effect"

import { RemoteReason, StateReason } from "@/shared/config/error.config"
import { Addressing, Provider } from "@/shared/config/remote.config"
import { RemoteId } from "@/shared/dto/remote.dto"

import { FileMemory, FileMemoryLayer } from "../adapter/file.memory.adapter"
import { Vault } from "../adapter/vault.adapter"
import { VaultMemoryLayer } from "../adapter/vault.memory.adapter"
import { RemoteLayer, RemoteRepository } from "./remote.repository"
import { RemoteSuite } from "./remote.suite.repository"

const key = (fill: number) => Redacted.make(new Uint8Array(32).fill(fill))
const unlocked = Layer.effectDiscard(Effect.flatMap(Vault, (vault) => vault.unlock(key(1)))).pipe(
  Layer.provideMerge(VaultMemoryLayer)
)
const layer = RemoteLayer.pipe(Layer.provideMerge(Layer.merge(FileMemoryLayer, unlocked)))

RemoteSuite("file", layer)

const id = RemoteId.make("0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11")
const other = RemoteId.make("1b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11")
const setting = {
  id,
  name: "NAS",
  provider: Provider.CUSTOM,
  endpoint: "https://a.test",
  region: "auto",
  addressing: Addressing.PATH,
  bucket: []
}
const credential = {
  accessKeyId: Redacted.make("AKIA-ACCESS"),
  secretAccessKey: Redacted.make("SUPER-SECRET"),
  sessionToken: Redacted.make("SESSION-TOKEN")
}
const nameOf = (remoteId: RemoteId) => `remote/${remoteId}.json`

it.effect("writes one versioned document without any secret in it", () =>
  Effect.gen(function* () {
    const [remote, memory] = [yield* RemoteRepository, yield* FileMemory]
    const saved = yield* remote.save(setting, credential)
    const { [nameOf(id)]: text = "" } = yield* memory.content
    expect(JSON.parse(text)).toMatchObject({ version: 1, setting: { name: "NAS" }, credential: { version: 1 } })
    for (const secret of ["AKIA-ACCESS", "SUPER-SECRET", "SESSION-TOKEN"]) {
      expect(text + JSON.stringify([saved, yield* remote.list])).not.toContain(secret)
    }
    const connection = yield* remote.connect(id)
    expect(connection.credential.sessionToken && Redacted.value(connection.credential.sessionToken)).toBe(
      "SESSION-TOKEN"
    )
    expect(JSON.stringify(connection)).not.toContain("SUPER-SECRET")
  }).pipe(Effect.provide(layer))
)

it.effect("shows every kind of damaged document as broken and never overwrites it", () =>
  Effect.gen(function* () {
    const [remote, memory] = [yield* RemoteRepository, yield* FileMemory]
    yield* remote.save(setting, credential)
    const { [nameOf(id)]: good = "" } = yield* memory.content
    const damaged = [
      "",
      good.slice(0, -5),
      good.replace(`"version": 1`, `"version": 2`),
      // Another server, another remote's file, and an altered box.
      good.replace("https://a.test", "https://evil.test"),
      good.replace(id, other),
      good.replace(/"cipher": "..../, `"cipher": "AAAA`)
    ]
    for (const text of damaged) {
      expect(text).not.toBe(good)
      yield* memory.plant(nameOf(id), text)
      const [record] = yield* remote.list
      expect(record).toMatchObject({ _tag: "Broken", remoteId: id })
      expect(JSON.stringify(record)).not.toContain("test")
      expect(yield* Effect.flip(remote.connect(id))).toMatchObject({ reason: RemoteReason.BROKEN })
      expect(yield* Effect.flip(remote.save(setting, credential))).toMatchObject({ reason: RemoteReason.BROKEN })
      expect((yield* memory.content)[nameOf(id)]).toBe(text)
    }
    yield* remote.remove(id)
    expect(yield* remote.list).toEqual([])
  }).pipe(Effect.provide(layer))
)

it.effect("binds a credential to its remote and its endpoint", () =>
  Effect.gen(function* () {
    const [remote, memory] = [yield* RemoteRepository, yield* FileMemory]
    yield* remote.save(setting, credential)
    const { [nameOf(id)]: good = "" } = yield* memory.content
    // A copy with a consistent id still carries the first remote's seal.
    yield* memory.plant(nameOf(other), good.replace(id, other))
    expect(yield* remote.find(other)).toMatchObject({ _tag: "Broken" })
    expect(yield* remote.find(id)).toMatchObject({ _tag: "Ready" })
    const moved = remote.save({ ...setting, endpoint: "https://b.test" })
    expect(yield* Effect.flip(moved)).toMatchObject({ reason: RemoteReason.SECRET_REQUIRED })
    expect((yield* memory.content)[nameOf(id)]).toBe(good)
  }).pipe(Effect.provide(layer))
)

it.effect("lists broken documents last and ignores files that are not remotes", () =>
  Effect.gen(function* () {
    const [remote, memory] = [yield* RemoteRepository, yield* FileMemory]
    yield* memory.plant(nameOf(other), "?")
    yield* memory.plant("remote/.DS_Store", "?")
    yield* memory.plant("remote/note.json", "?")
    yield* remote.save(setting, credential)
    expect((yield* remote.list).map(({ _tag }) => _tag)).toEqual(["Ready", "Broken"])
  }).pipe(Effect.provide(layer))
)

it.effect("reports a disk that refuses the write", () =>
  Effect.gen(function* () {
    const [remote, memory] = [yield* RemoteRepository, yield* FileMemory]
    yield* memory.failAfter(0)
    expect(yield* Effect.flip(remote.save(setting, credential))).toMatchObject({
      _tag: "StateError",
      reason: StateReason.WRITE
    })
  }).pipe(Effect.provide(layer))
)

it.effect("does not call a remote broken only because the vault is locked", () =>
  Effect.gen(function* () {
    const remote = yield* RemoteRepository
    expect(yield* Effect.flip(remote.save(setting, credential))).toMatchObject({ reason: StateReason.KEY_MISSING })
  }).pipe(Effect.provide(RemoteLayer.pipe(Layer.provide([FileMemoryLayer, VaultMemoryLayer]))))
)
