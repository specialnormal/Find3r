import { expect, it } from "@effect/vitest"
import { Effect, Option, type Layer } from "effect"
import { describe } from "vitest"

import { KeySourceName } from "@/shared/config/app.config"
import { StateReason } from "@/shared/config/error.config"

import { VaultRepository } from "./vault.repository"

/** What every `VaultRepository` must do. The layer must start on an empty directory with a writable key file. */
export const VaultRepositorySuite = <E>(name: string, layer: Layer.Layer<VaultRepository, E>) =>
  describe(`${name} vault repository`, () => {
    it.effect("creates one key and records it once", () =>
      Effect.gen(function* () {
        const vault = yield* VaultRepository
        const source = KeySourceName.DATA_FILE
        expect([yield* vault.record, yield* vault.readKey(source)]).toEqual([Option.none(), Option.none()])
        expect(yield* vault.hasCiphertext).toBe(false)
        const key = yield* vault.createKey(source)
        expect((yield* Effect.flip(vault.createKey(source))).reason).toBe(StateReason.WRITE)
        const fingerprint = yield* vault.fingerprint(key)
        const found = Option.getOrThrow(yield* vault.readKey(source))
        expect(yield* vault.fingerprint(found)).toBe(fingerprint)
        yield* vault.unlock(key)
        const record = { version: 1, source, fingerprint, warning: [] } as const
        yield* vault.saveRecord(record)
        expect(yield* vault.record).toEqual(Option.some(record))
        expect((yield* Effect.flip(vault.saveRecord(record))).reason).toBe(StateReason.WRITE)
      }).pipe(Effect.provide(layer))
    )
  })
