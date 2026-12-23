import { expect, it } from "@effect/vitest"
import { Effect, Layer, Redacted } from "effect"

import { DataPath, KeySourceName } from "@/shared/config/app.config"
import { StateReason } from "@/shared/config/error.config"

import { FileMemory, FileMemoryLayer } from "../adapter/file.memory.adapter"
import { KeyMemoryFrom, KeyMemoryLayer } from "../adapter/key.memory.adapter"
import { VaultMemoryLayer } from "../adapter/vault.memory.adapter"
import { VaultRepository, VaultRepositoryLayer } from "./vault.repository"
import { VaultRepositorySuite } from "./vault.suite.repository"

const layerWith = (key: typeof KeyMemoryLayer) =>
  VaultRepositoryLayer.pipe(Layer.provideMerge(FileMemoryLayer), Layer.provide([key, VaultMemoryLayer]))

VaultRepositorySuite("file", layerWith(KeyMemoryLayer))

it.effect("treats an unreadable record as corrupt, never as absent", () =>
  Effect.gen(function* () {
    const [vault, memory] = [yield* VaultRepository, yield* FileMemory]
    for (const text of ["", "{", `{"version":2,"source":"env","fingerprint":"a","warning":[]}`]) {
      yield* memory.plant(DataPath.VAULT, text)
      expect(yield* Effect.flip(vault.record)).toMatchObject({ _tag: "StateError", reason: StateReason.CORRUPT })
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
    const [vault, memory] = [yield* VaultRepository, yield* FileMemory]
    const reason = (source: KeySourceName) => Effect.map(Effect.flip(vault.readKey(source)), (error) => error.reason)
    expect(yield* reason(KeySourceName.ENV)).toBe(StateReason.KEY_INVALID)
    expect(yield* reason(KeySourceName.KEYCHAIN)).toBe(StateReason.KEY_UNAVAILABLE)
    const short = Redacted.make(new Uint8Array(3))
    expect((yield* Effect.flip(vault.unlock(short))).reason).toBe(StateReason.KEY_INVALID)
    expect((yield* Effect.flip(vault.fingerprint(short))).reason).toBe(StateReason.KEY_INVALID)
    yield* memory.failAfter(0)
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
