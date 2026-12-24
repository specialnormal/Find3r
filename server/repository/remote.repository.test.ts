import { expect, it } from "@effect/vitest"
import { Effect, Layer, Redacted, Schema } from "effect"
import { SecureRandom } from "effect/crypto"

import { RemoteReason, StateReason } from "@/shared/config/error.config"
import { Addressing, Provider } from "@/shared/config/remote.config"
import { RemoteId } from "@/shared/dto/remote.dto"

import { StoreMemory, StoreMemoryLayer } from "../adapter/store.memory.adapter"
import { Vault } from "../adapter/vault.adapter"
import { VaultMemoryLayer } from "../adapter/vault.memory.adapter"
import { DocumentContext, SealedText } from "./remote.mapper"
import { RemoteLayer, RemoteRepository } from "./remote.repository"
import { RemoteSuite } from "./remote.suite.repository"

const key = (fill: number) => Redacted.make(new Uint8Array(32).fill(fill))
const unlocked = Layer.effectDiscard(Effect.flatMap(Vault, (vault) => vault.unlock(key(1)))).pipe(
  Layer.provideMerge(VaultMemoryLayer)
)
const layer = RemoteLayer.pipe(
  Layer.provideMerge(Layer.merge(StoreMemoryLayer, unlocked)),
  Layer.provide(SecureRandom.layerWebCrypto)
)

RemoteSuite("stored", layer)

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
/** The document as it is inside its seal, and a way to put another one in its place. */
const open = Effect.fnUntraced(function* (remoteId: RemoteId) {
  const { [remoteId]: box = "" } = yield* (yield* StoreMemory).content
  const sealed = yield* Schema.decodeEffect(SealedText)(box)
  return Redacted.value(yield* (yield* Vault).open(sealed, DocumentContext(remoteId)))
})
const plant = Effect.fnUntraced(function* (remoteId: RemoteId, text: string) {
  const sealed = yield* (yield* Vault).seal(Redacted.make(text), DocumentContext(remoteId))
  yield* (yield* StoreMemory).plant({ id: remoteId, sealed: yield* Schema.encodeEffect(SealedText)(sealed) })
})

it.effect("stores nothing anybody could read, not even the name", () =>
  Effect.gen(function* () {
    const [remote, memory] = [yield* RemoteRepository, yield* StoreMemory]
    const saved = yield* remote.save(setting, credential)
    const stored = JSON.stringify(yield* memory.content)
    for (const text of ["NAS", "a.test"]) expect(stored).not.toContain(text)
    const inner = yield* open(id)
    expect(JSON.parse(inner)).toMatchObject({ version: 2, setting: { name: "NAS" }, credential: { version: 1 } })
    for (const secret of ["AKIA-ACCESS", "SUPER-SECRET", "SESSION-TOKEN"]) {
      expect(inner + stored + JSON.stringify([saved, yield* remote.list])).not.toContain(secret)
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
    const [remote, memory] = [yield* RemoteRepository, yield* StoreMemory]
    yield* remote.save(setting, credential)
    const good = yield* open(id)
    const { [id]: box = "" } = yield* memory.content
    const inside = [
      "",
      good.slice(0, -5),
      good.replace(`"version":2`, `"version":3`),
      // Another server, another remote's document, and an altered box.
      good.replace("https://a.test", "https://evil.test"),
      good.replace(id, other),
      good.replace(/"cipher":"..../, `"cipher":"AAAA`)
    ].map((text) => {
      expect(text).not.toBe(good)
      return plant(id, text)
    })
    const outside = ["", "?", box.replace(/"cipher":"..../, `"cipher":"AAAA`)].map((sealed) =>
      memory.plant({ id, sealed })
    )
    for (const damage of [...inside, ...outside]) {
      yield* damage
      const { [id]: before } = yield* memory.content
      const [record] = yield* remote.list
      expect(record).toMatchObject({ _tag: "Broken", remoteId: id })
      expect(JSON.stringify(record)).not.toContain("test")
      expect(yield* Effect.flip(remote.connect(id))).toMatchObject({ reason: RemoteReason.BROKEN })
      expect(yield* Effect.flip(remote.save(setting, credential))).toMatchObject({ reason: RemoteReason.BROKEN })
      expect((yield* memory.content)[id]).toBe(before)
    }
    yield* remote.remove(id)
    expect(yield* remote.list).toEqual([])
  }).pipe(Effect.provide(layer))
)

it.effect("binds a document to its remote, and a credential to its remote and endpoint", () =>
  Effect.gen(function* () {
    const [remote, memory] = [yield* RemoteRepository, yield* StoreMemory]
    yield* remote.save(setting, credential)
    const { [id]: sealed = "" } = yield* memory.content
    yield* memory.plant({ id: other, sealed })
    expect(yield* remote.find(other)).toMatchObject({ _tag: "Broken" })
    // A document with a consistent id still carries the first remote's credential.
    yield* plant(other, (yield* open(id)).replace(id, other))
    expect(yield* remote.find(other)).toMatchObject({ _tag: "Broken" })
    expect(yield* remote.find(id)).toMatchObject({ _tag: "Ready" })
    const moved = remote.save({ ...setting, endpoint: "https://b.test" })
    expect(yield* Effect.flip(moved)).toMatchObject({ reason: RemoteReason.SECRET_REQUIRED })
    expect((yield* memory.content)[id]).toBe(sealed)
  }).pipe(Effect.provide(layer))
)

it.effect("draws a new scope only when the remote may lead to other content", () =>
  Effect.gen(function* () {
    const remote = yield* RemoteRepository
    const scopeAfter = (save: ReturnType<typeof remote.save>) =>
      Effect.map(Effect.andThen(save, open(id)), (text) => String(JSON.parse(text).scope))
    const first = yield* scopeAfter(remote.save(setting, credential))
    expect(yield* scopeAfter(remote.save({ ...setting, name: "Renamed" }))).toBe(first)
    const second = yield* scopeAfter(remote.save(setting, credential))
    expect(second).not.toBe(first)
    yield* remote.remove(id)
    expect([first, second]).not.toContain(yield* scopeAfter(remote.save(setting, credential)))
  }).pipe(Effect.provide(layer))
)

it.effect("lists broken documents last and ignores rows that are not remotes", () =>
  Effect.gen(function* () {
    const [remote, memory] = [yield* RemoteRepository, yield* StoreMemory]
    yield* memory.plant({ id: other, sealed: "?" })
    yield* memory.plant({ id: "note", sealed: "?" })
    yield* remote.save(setting, credential)
    expect((yield* remote.list).map(({ _tag }) => _tag)).toEqual(["Ready", "Broken"])
  }).pipe(Effect.provide(layer))
)

it.effect("reports a disk that refuses the write", () =>
  Effect.gen(function* () {
    const [remote, memory] = [yield* RemoteRepository, yield* StoreMemory]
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
  }).pipe(
    Effect.provide(RemoteLayer.pipe(Layer.provide([StoreMemoryLayer, VaultMemoryLayer, SecureRandom.layerWebCrypto])))
  )
)
