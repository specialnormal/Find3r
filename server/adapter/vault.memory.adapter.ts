import { Effect, Layer, Redacted } from "effect"
import { Base64 } from "effect/encoding"

import { Vault, VaultError, VaultReason } from "./vault.adapter"

const encoder = new TextEncoder()

/**
 * A vault that keeps the real one's rules (32-byte keys, bound context, fresh nonces) with a toy cipher.
 * It protects nothing, so only tests may use it.
 */
export const VaultMemoryLayer = Layer.sync(Vault, () => {
  let held: Uint8Array | undefined
  let serial = 0

  const print = (key: Uint8Array) => Array.from(key, (value) => value.toString(16).padStart(2, "0")).join("")
  const valid = (key: Redacted.Redacted<Uint8Array>) =>
    Effect.suspend(() => {
      const byte = Redacted.value(key)
      return byte.length === 32 ? Effect.succeed(byte) : new VaultError({ reason: VaultReason.KEY_INVALID })
    })
  const unlocked = Effect.suspend(() => (held ? Effect.succeed(held) : new VaultError({ reason: VaultReason.LOCKED })))
  const mask = (byte: Uint8Array, key: Uint8Array) => byte.map((value, index) => value ^ (key[index % 32] ?? 0) ^ 0x5a)
  // The tag ties the cipher to the key, context and nonce, which is all a test can observe of AES-GCM.
  const tag = (key: Uint8Array, context: string, nonce: string) => `${print(key)}|${context}|${nonce}|`

  return Vault.of({
    fingerprint: (key) => Effect.map(valid(key), (byte) => print(byte).split("").reverse().join("")),
    unlock: (key) =>
      Effect.map(valid(key), (byte) => {
        held = byte.slice()
      }),
    wrap: (plain, context) =>
      Effect.map(unlocked, (key) => {
        const head = encoder.encode(tag(key, context, `${++serial}`.padStart(9, "0")))
        const byte = new Uint8Array(head.length + plain.length)
        byte.set(head)
        byte.set(plain, head.length)
        return mask(byte, key)
      }),
    unwrap: (wrapped, context) =>
      Effect.gen(function* () {
        const key = yield* unlocked
        const byte = mask(wrapped, key)
        const size = encoder.encode(tag(key, context, "0".repeat(9))).length
        const start = `${print(key)}|${context}|`
        if (!new TextDecoder().decode(byte.subarray(0, size)).startsWith(start)) {
          return yield* new VaultError({ reason: VaultReason.REJECTED })
        }
        return byte.slice(size)
      }),
    name: (text) =>
      Effect.map(unlocked, (key) => {
        const place = key.slice()
        encoder.encode(text).forEach((value, index) => {
          place[index % 32] = ((place[index % 32] ?? 0) * 31 + value + index) % 256
        })
        return place
      }),
    seal: (plain, context) =>
      Effect.map(unlocked, (key) => {
        const nonce = Base64.encode(encoder.encode(`nonce-${++serial}`))
        const byte = encoder.encode(tag(key, context, nonce) + Redacted.value(plain))
        return { version: 1, nonce, cipher: Base64.encode(mask(byte, key)) }
      }),
    open: ({ cipher, nonce }, context) =>
      Effect.gen(function* () {
        const key = yield* unlocked
        const rejected = new VaultError({ reason: VaultReason.REJECTED })
        const byte = yield* Effect.mapError(Effect.fromResult(Base64.decode(cipher)), () => rejected)
        const text = new TextDecoder().decode(mask(byte, key))
        const expected = tag(key, context, nonce)
        return text.startsWith(expected) ? Redacted.make(text.slice(expected.length)) : yield* rejected
      })
  })
})
