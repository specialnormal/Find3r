import { expect, it } from "@effect/vitest"
import { Effect } from "effect"

import { KeySourceName } from "@/shared/config/app.config"
import { StateReason } from "@/shared/config/error.config"

import { VaultMemoryRepositoryFrom, VaultMemoryRepositoryLayer } from "./vault.memory.repository"
import { VaultRepository } from "./vault.repository"
import { VaultRepositorySuite } from "./vault.suite.repository"

VaultRepositorySuite("memory", VaultMemoryRepositoryLayer)

it.effect("can start with an invalid key and an unreachable Keychain", () =>
  Effect.gen(function* () {
    const vault = yield* VaultRepository
    expect((yield* Effect.flip(vault.readKey(KeySourceName.ENV))).reason).toBe(StateReason.KEY_INVALID)
    expect((yield* Effect.flip(vault.createKey(KeySourceName.KEYCHAIN))).reason).toBe(StateReason.KEY_UNAVAILABLE)
  }).pipe(
    Effect.provide(
      VaultMemoryRepositoryFrom({
        supported: [KeySourceName.ENV, KeySourceName.KEYCHAIN],
        key: { env: null },
        unavailable: [KeySourceName.KEYCHAIN]
      })
    )
  )
)
