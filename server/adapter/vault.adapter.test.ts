import { expect, it } from "@effect/vitest"
import { Effect, Layer, Redacted } from "effect"
import { Aead, Digest, Kdf, Mac, SecureRandom } from "effect/crypto"

import { Vault, VaultLayer, VaultReason } from "./vault.adapter"
import { VaultSuite } from "./vault.suite.adapter"

const crypto = Layer.provideMerge(
  Layer.mergeAll(Aead.layerWebCrypto, Digest.layerWebCrypto, Kdf.layerWebCrypto, Mac.layerWebCrypto),
  SecureRandom.layerWebCrypto
)
const layer = Layer.provide(VaultLayer, crypto)
const key = () => Redacted.make(new Uint8Array(32).fill(7))

VaultSuite("AES-256-GCM", layer)

it.effect("prints the same fingerprint for ever, because it is stored on disk", () =>
  Effect.gen(function* () {
    const vault = yield* Vault
    // printf 'find3r master key fingerprint v1\0' + 32 bytes of 07, through shasum -a 256.
    expect(yield* vault.fingerprint(key())).toBe("b5cd79a72891480931724bba1fc1dba36ff464a1c9b367684a828479d6bbe1f8")
  }).pipe(Effect.provide(layer))
)

it.effect("holds its own copy of the key and rejects malformed boxes", () =>
  Effect.gen(function* () {
    const vault = yield* Vault
    const mine = new Uint8Array(32).fill(7)
    yield* vault.unlock(Redacted.make(mine))
    mine.fill(0)
    const sealed = yield* vault.seal(Redacted.make("secret"), "a")
    yield* vault.unlock(key())
    expect(Redacted.value(yield* vault.open(sealed, "a"))).toBe("secret")
    for (const bad of [
      { ...sealed, nonce: "AAAA" },
      { ...sealed, nonce: "" },
      { ...sealed, cipher: "" },
      { ...sealed, cipher: sealed.cipher.slice(0, -8) }
    ]) {
      expect((yield* Effect.flip(vault.open(bad, "a"))).reason).toBe(VaultReason.REJECTED)
    }
  }).pipe(Effect.provide(layer))
)
