import { expect, it } from "@effect/vitest"
import { Effect, Layer, Option, Redacted, Schema } from "effect"
import { SecureRandom } from "effect/crypto"

import { DataPath, KeySourceName } from "@/shared/config/app.config"
import { StateReason } from "@/shared/config/error.config"
import { Addressing, Provider } from "@/shared/config/remote.config"
import { RemoteId } from "@/shared/dto/remote.dto"

import { FileMemory, FileMemoryLayer } from "../adapter/file.memory.adapter"
import { KeyMemoryFrom, KeyMemoryLayer } from "../adapter/key.memory.adapter"
import { StoreMemory, StoreMemoryLayer } from "../adapter/store.memory.adapter"
import { Vault } from "../adapter/vault.adapter"
import { VaultMemoryLayer } from "../adapter/vault.memory.adapter"
import { CredentialText, FormerToText, SealContext } from "./remote.mapper"
import { RemoteLayer, RemoteRepository } from "./remote.repository"
import { IsMoved, VaultRepository, VaultRepositoryLayer } from "./vault.repository"
import { VaultRepositorySuite } from "./vault.suite.repository"

const layerWith = (key: typeof KeyMemoryLayer) =>
  Layer.merge(VaultRepositoryLayer, RemoteLayer).pipe(
    Layer.provideMerge(Layer.mergeAll(FileMemoryLayer, StoreMemoryLayer, VaultMemoryLayer)),
    Layer.provide([key, SecureRandom.layerWebCrypto])
  )

VaultRepositorySuite("stored", layerWith(KeyMemoryLayer))

it.effect("treats an unreadable record as corrupt, never as absent", () =>
  Effect.gen(function* () {
    const [vault, memory] = [yield* VaultRepository, yield* FileMemory]
    for (const text of ["", "{", `{"version":2,"source":"env","fingerprint":"a","warning":[]}`]) {
      yield* memory.plant(DataPath.VAULT, text)
      expect(yield* Effect.flip(vault.former)).toMatchObject({ _tag: "StateError", reason: StateReason.CORRUPT })
    }
  }).pipe(Effect.provide(layerWith(KeyMemoryLayer)))
)

it.effect("counts a document nobody can read as ciphertext", () =>
  Effect.gen(function* () {
    const [vault, memory] = [yield* VaultRepository, yield* FileMemory]
    yield* memory.plant(`${DataPath.REMOTE}/anything.json`, "\0")
    expect(yield* vault.hasCiphertext).toBe(true)
  }).pipe(Effect.provide(layerWith(KeyMemoryLayer)))
)

it.effect("tells an invalid key from an unreachable place and from a full disk", () =>
  Effect.gen(function* () {
    const [vault, store] = [yield* VaultRepository, yield* StoreMemory]
    const reason = (source: KeySourceName) => Effect.map(Effect.flip(vault.readKey(source)), (error) => error.reason)
    expect(yield* reason(KeySourceName.ENV)).toBe(StateReason.KEY_INVALID)
    expect(yield* reason(KeySourceName.KEYCHAIN)).toBe(StateReason.KEY_UNAVAILABLE)
    const short = Redacted.make(new Uint8Array(3))
    expect((yield* Effect.flip(vault.unlock(short))).reason).toBe(StateReason.KEY_INVALID)
    expect((yield* Effect.flip(vault.fingerprint(short))).reason).toBe(StateReason.KEY_INVALID)
    yield* store.failAfter(0)
    const record = { version: 1, source: KeySourceName.ENV, fingerprint: "a", warning: [] } as const
    expect((yield* Effect.flip(vault.saveRecord(record))).reason).toBe(StateReason.WRITE)
  }).pipe(
    Effect.provide(
      layerWith(
        KeyMemoryFrom({
          supported: [KeySourceName.ENV, KeySourceName.KEYCHAIN],
          key: { [KeySourceName.ENV]: null },
          unavailable: [KeySourceName.KEYCHAIN]
        })
      )
    )
  )
)

const setting = {
  id: RemoteId.make("0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11"),
  name: "NAS",
  provider: Provider.CUSTOM,
  endpoint: "https://a.test",
  region: "auto",
  addressing: Addressing.PATH,
  bucket: []
}
const broken = "1b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11"
const key = Redacted.make(new Uint8Array(32).fill(1))
const record = { version: 1, source: KeySourceName.DATA_FILE, fingerprint: "a", warning: [] } as const
const fileOf = (id: string) => `${DataPath.REMOTE}/${id}.json`

/** A data directory as version 0.3 leaves it, with one good remote and one damaged one. */
const plantFormer = Effect.gen(function* () {
  const [vault, sealer, memory] = [yield* VaultRepository, yield* Vault, yield* FileMemory]
  yield* vault.unlock(key)
  const credential = { accessKeyId: Redacted.make("AKIA"), secretAccessKey: Redacted.make("SECRET") }
  const text = yield* Schema.encodeEffect(CredentialText)(credential)
  const sealed = yield* sealer.seal(Redacted.make(text), SealContext(setting))
  yield* memory.plant(fileOf(setting.id), JSON.stringify({ version: 1, setting, credential: sealed }))
  yield* memory.plant(fileOf(broken), "{")
  yield* memory.plant(`${DataPath.REMOTE}/note.txt`, "mine")
  yield* memory.plant(DataPath.VAULT, JSON.stringify(record))
})

it.effect("moves the files of an older version into the database, whole and sealed", () =>
  Effect.gen(function* () {
    yield* plantFormer
    const [vault, remote] = [yield* VaultRepository, yield* RemoteRepository]
    expect(yield* vault.former).toEqual(Option.some(record))
    expect(yield* remote.list).toEqual([])
    yield* vault.adopt(record)
    expect(yield* vault.record).toEqual(Option.some(record))
    expect(yield* remote.list).toMatchObject([
      { _tag: "Ready", setting, hasSecret: true },
      { _tag: "Broken", remoteId: broken }
    ])
    expect(Redacted.value((yield* remote.connect(setting.id)).credential.secretAccessKey)).toBe("SECRET")
    // What is not ours stays, and what is left stops the older version.
    const { [DataPath.VAULT]: mark = "", ...left } = yield* (yield* FileMemory).content
    expect(left).toEqual({ [`${DataPath.REMOTE}/note.txt`]: "mine" })
    expect([IsMoved(mark), IsMoved(JSON.stringify(record))]).toEqual([true, false])
    const stored = JSON.stringify(yield* (yield* StoreMemory).content)
    for (const text of ["NAS", "a.test", "SECRET"]) expect(stored).not.toContain(text)
  }).pipe(Effect.provide(layerWith(KeyMemoryLayer)))
)

it.effect("stops the older version before anything is taken from it, and goes on from any step", () =>
  Effect.gen(function* () {
    yield* plantFormer
    const [vault, file, store] = [yield* VaultRepository, yield* FileMemory, yield* StoreMemory]
    const { [DataPath.VAULT]: _, ...before } = yield* file.content
    const markNow = Effect.map(file.content, (content) => IsMoved(content[DataPath.VAULT] ?? ""))
    yield* file.failAfter(0)
    expect((yield* Effect.flip(vault.adopt(record))).reason).toBe(StateReason.WRITE)
    expect([yield* markNow, yield* vault.record]).toEqual([false, Option.none()])
    yield* file.heal
    // Were the mark to come after the database, an edit made in between with the older version would be lost.
    yield* store.failAfter(0)
    expect((yield* Effect.flip(vault.adopt(record))).reason).toBe(StateReason.WRITE)
    expect(yield* markNow).toBe(true)
    expect(yield* file.content).toMatchObject(before)
    // The next start still knows which key the older version used.
    expect(yield* vault.former).toEqual(Option.some(record))
    yield* store.failAfter(Number.POSITIVE_INFINITY)
    yield* file.failAfter(1)
    expect((yield* Effect.flip(vault.adopt(record))).reason).toBe(StateReason.WRITE)
    expect(yield* vault.record).toEqual(Option.some(record))
    yield* file.heal
    expect((yield* file.content)[fileOf(setting.id)]).toBeDefined()
    yield* vault.tidy
    yield* vault.tidy
    expect(Object.keys(yield* file.content).sort()).toEqual([`${DataPath.REMOTE}/note.txt`, DataPath.VAULT])
    expect(yield* (yield* RemoteRepository).list).toHaveLength(2)
  }).pipe(Effect.provide(layerWith(KeyMemoryLayer)))
)

it.effect("moves nothing while one of the files cannot be read", () =>
  Effect.gen(function* () {
    yield* plantFormer
    const [vault, file] = [yield* VaultRepository, yield* FileMemory]
    yield* file.block(fileOf(broken))
    expect((yield* Effect.flip(vault.adopt(record))).reason).toBe(StateReason.READ)
    expect(yield* vault.record).toEqual(Option.none())
    expect(yield* vault.former).toEqual(Option.some(record))
  }).pipe(Effect.provide(layerWith(KeyMemoryLayer)))
)

it("keeps a damaged document as it is", () => {
  expect(FormerToText("{", crypto.randomUUID())).toBe("{")
})
