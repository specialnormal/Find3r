import { expect, it } from "@effect/vitest"
import { Effect, Redacted, type Layer } from "effect"
import { describe } from "vitest"

import { Vault, VaultReason } from "./vault.adapter"

const key = (fill: number, size = 32) => Redacted.make(new Uint8Array(size).fill(fill))

/** What every `Vault` implementation must do. The layer must start locked. */
export const VaultSuite = <E>(name: string, layer: Layer.Layer<Vault, E>) =>
  describe(`${name} vault`, () => {
    it.effect("opens what it sealed, for the same context only", () =>
      Effect.gen(function* () {
        const vault = yield* Vault
        yield* vault.unlock(key(1))
        const secret = Redacted.make("ความลับ")
        const sealed = yield* vault.seal(secret, "id|https://a.test")
        expect(Redacted.value(yield* vault.open(sealed, "id|https://a.test"))).toBe("ความลับ")
        expect((yield* Effect.flip(vault.open(sealed, "id|https://b.test"))).reason).toBe(VaultReason.REJECTED)
        expect((yield* vault.seal(secret, "id|https://a.test")).nonce).not.toBe(sealed.nonce)
        const altered = { ...sealed, cipher: `AAAA${sealed.cipher.slice(4)}` }
        expect((yield* Effect.flip(vault.open(altered, "id|https://a.test"))).reason).toBe(VaultReason.REJECTED)
      }).pipe(Effect.provide(layer))
    )

    it.effect("rejects another key and tells keys apart by fingerprint", () =>
      Effect.gen(function* () {
        const vault = yield* Vault
        yield* vault.unlock(key(1))
        const sealed = yield* vault.seal(Redacted.make("secret"), "context")
        yield* vault.unlock(key(2))
        expect((yield* Effect.flip(vault.open(sealed, "context"))).reason).toBe(VaultReason.REJECTED)
        expect(yield* vault.fingerprint(key(1))).toBe(yield* vault.fingerprint(key(1)))
        expect(yield* vault.fingerprint(key(1))).not.toBe(yield* vault.fingerprint(key(2)))
      }).pipe(Effect.provide(layer))
    )

    it.effect("wraps bytes and names places under keys that follow from the held one", () =>
      Effect.gen(function* () {
        const vault = yield* Vault
        const byte = Uint8Array.from({ length: 300 }, (_, index) => index % 256)
        yield* vault.unlock(key(1))
        const [wrapped, place] = [yield* vault.wrap(byte, "a"), yield* vault.name("a")]
        expect(yield* vault.unwrap(wrapped, "a")).toEqual(byte)
        expect(yield* vault.wrap(byte, "a")).not.toEqual(wrapped)
        expect((yield* Effect.flip(vault.unwrap(wrapped, "b"))).reason).toBe(VaultReason.REJECTED)
        expect((yield* Effect.flip(vault.unwrap(wrapped.slice(0, 5), "a"))).reason).toBe(VaultReason.REJECTED)
        expect([place.length, yield* vault.name("a")]).toEqual([32, place])
        expect(yield* vault.name("b")).not.toEqual(place)
        yield* vault.unlock(key(2))
        expect(yield* vault.name("a")).not.toEqual(place)
        expect((yield* Effect.flip(vault.unwrap(wrapped, "a"))).reason).toBe(VaultReason.REJECTED)
      }).pipe(Effect.provide(layer))
    )

    it.effect("stays locked until it gets a 32-byte key", () =>
      Effect.gen(function* () {
        const vault = yield* Vault
        expect((yield* Effect.flip(vault.unlock(key(1, 16)))).reason).toBe(VaultReason.KEY_INVALID)
        expect((yield* Effect.flip(vault.seal(Redacted.make("a"), ""))).reason).toBe(VaultReason.LOCKED)
        expect((yield* Effect.flip(vault.wrap(new Uint8Array(), ""))).reason).toBe(VaultReason.LOCKED)
        expect((yield* Effect.flip(vault.name(""))).reason).toBe(VaultReason.LOCKED)
      }).pipe(Effect.provide(layer))
    )
  })
