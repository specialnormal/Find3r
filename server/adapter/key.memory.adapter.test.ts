import { expect, it } from "@effect/vitest"
import { Effect } from "effect"

import { KeySourceName } from "@/shared/config/app.config"

import { KeyReason, KeySource } from "./key.adapter"
import { KeyMemoryFrom, KeyMemoryLayer } from "./key.memory.adapter"
import { KeySuite } from "./key.suite.adapter"

KeySuite("memory", KeyMemoryLayer, KeySourceName.DATA_FILE)

it.effect("reports an invalid key, an unreachable place and a read-only one", () =>
  Effect.gen(function* () {
    const key = yield* KeySource
    expect((yield* Effect.flip(key.read(KeySourceName.ENV_FILE))).reason).toBe(KeyReason.INVALID)
    expect((yield* Effect.flip(key.read(KeySourceName.KEYCHAIN))).reason).toBe(KeyReason.UNAVAILABLE)
    expect((yield* Effect.flip(key.read(KeySourceName.DATA_FILE))).reason).toBe(KeyReason.UNAVAILABLE)
    expect(key.supported).not.toContain(KeySourceName.KEYCHAIN)
    expect((yield* Effect.flip(key.create(KeySourceName.ENV))).reason).toBe(KeyReason.REFUSED)
  }).pipe(
    Effect.provide(
      KeyMemoryFrom({
        supported: [KeySourceName.ENV_FILE, KeySourceName.ENV, KeySourceName.KEYCHAIN],
        key: { [KeySourceName.ENV_FILE]: null },
        unavailable: [KeySourceName.KEYCHAIN]
      })
    )
  )
)
