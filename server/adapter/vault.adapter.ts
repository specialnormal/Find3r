import { Context, Effect, Layer, Redacted, Schema } from "effect"
import { Aead, Digest, Kdf, Mac, SecureRandom } from "effect/crypto"
import { Base64 } from "effect/encoding"

export const VaultReason = {
  /** `unlock` has not succeeded yet. */
  LOCKED: "locked",
  /** The key must be exactly 32 bytes. */
  KEY_INVALID: "key-invalid",
  /** Wrong key, wrong context or altered bytes. AES-GCM cannot tell them apart. */
  REJECTED: "rejected"
} as const

export class VaultError extends Schema.TaggedError<VaultError>()("VaultError", { reason: Schema.Enum(VaultReason) }) {}

/** AES-256-GCM output. A fresh nonce is drawn for every seal. All fields are base64. */
export const Sealed = Schema.Struct({
  version: Schema.tag(1),
  nonce: Schema.String.check(Schema.isBase64()),
  cipher: Schema.String.check(Schema.isBase64())
})
export interface Sealed extends Schema.Schema.Type<typeof Sealed> {}

/** Seals secrets with one master key held in memory. Knows nothing about files or where the key came from. */
export interface VaultInterface {
  /** Identifies a key without revealing it: hex SHA-256 over a fixed label and the key. */
  readonly fingerprint: (key: Redacted.Redacted<Uint8Array>) => Effect.Effect<string, VaultError>
  /** Holds the key for `seal` and `open`. Replaces an earlier key. */
  readonly unlock: (key: Redacted.Redacted<Uint8Array>) => Effect.Effect<void, VaultError>
  /** `context` is authenticated but not stored. `open` needs the same text. */
  readonly seal: (plain: Redacted.Redacted<string>, context: string) => Effect.Effect<Sealed, VaultError>
  readonly open: (sealed: Sealed, context: string) => Effect.Effect<Redacted.Redacted<string>, VaultError>
  /** Like `seal`, for the many bytes of a cache and under a key of their own. The nonce comes first in the answer. */
  readonly wrap: (plain: Uint8Array, context: string) => Effect.Effect<Uint8Array, VaultError>
  readonly unwrap: (wrapped: Uint8Array, context: string) => Effect.Effect<Uint8Array, VaultError>
  /** 32 bytes that stand for a text. Without the key nobody can tell which, or check a guess. */
  readonly name: (text: string) => Effect.Effect<Uint8Array, VaultError>
}

export class Vault extends Context.Service<Vault, VaultInterface>()("find3r/Vault") {}

/** Both labels are part of the stored format. Changing one makes every existing data directory unreadable. */
const VaultLabel = {
  FINGERPRINT: "find3r master key fingerprint v1\0",
  CONTEXT: "find3r credential v1\0",
  /** What the keys of the cache are derived with. A change only empties the cache. */
  WRAP: "find3r cache content v1\0",
  NAME: "find3r cache place v1\0"
} as const

const { keyLength: keySize, nonceLength: nonceSize } = Aead.aes256Gcm
const encoder = new TextEncoder()
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
const rejected = () => new VaultError({ reason: VaultReason.REJECTED })

export const VaultLayer = Layer.effect(
  Vault,
  Effect.gen(function* () {
    const aead = yield* Aead.Aead
    const digest = yield* Digest.Digest
    const random = yield* SecureRandom.SecureRandom
    const [kdf, mac] = [yield* Kdf.Kdf, yield* Mac.Mac]
    let held: { readonly seal: Aead.Key; readonly wrap: Aead.Key; readonly name: Mac.Key } | undefined

    const valid = (key: Redacted.Redacted<Uint8Array>) =>
      Effect.suspend(() => {
        const byte = Redacted.value(key)
        return byte.length === keySize
          ? Effect.succeed(byte.slice())
          : new VaultError({ reason: VaultReason.KEY_INVALID })
      })
    const unlocked = Effect.suspend(() =>
      held ? Effect.succeed(held) : new VaultError({ reason: VaultReason.LOCKED })
    )
    const bind = (context: string) => encoder.encode(VaultLabel.CONTEXT + context)
    const byteOf = (text: string) => Effect.mapError(Effect.fromResult(Base64.decode(text)), rejected)

    return Vault.of({
      fingerprint: Effect.fn("Vault.fingerprint")(function* (key) {
        const byte = yield* valid(key)
        const label = encoder.encode(VaultLabel.FINGERPRINT)
        const input = new Uint8Array(label.length + byte.length)
        input.set(label)
        input.set(byte, label.length)
        return yield* digest.digestHex(Digest.sha256, input)
      }),
      unlock: Effect.fn("Vault.unlock")(function* (key) {
        const byte = yield* valid(key)
        const derive = (label: string) =>
          kdf.derive(Kdf.hkdfSha256, byte, { salt: new Uint8Array(), info: encoder.encode(label), length: keySize })
        // The length was checked, so AES-GCM accepts the key.
        held = yield* Effect.all({
          seal: Aead.key(Aead.aes256Gcm, byte),
          wrap: Effect.flatMap(derive(VaultLabel.WRAP), (own) => Aead.key(Aead.aes256Gcm, own)),
          name: Effect.flatMap(derive(VaultLabel.NAME), (own) => Mac.key(Mac.hmacSha256, own))
        }).pipe(Effect.orDie)
      }),
      wrap: Effect.fn("Vault.wrap")(function* (plain, context) {
        const { wrap } = yield* unlocked
        const nonce = yield* random.randomBytes(nonceSize)
        const cipher = yield* Effect.orDie(aead.encrypt(wrap, plain, { nonce, aad: encoder.encode(context) }))
        const byte = new Uint8Array(nonce.length + cipher.length)
        byte.set(nonce)
        byte.set(cipher, nonce.length)
        return byte
      }),
      unwrap: Effect.fn("Vault.unwrap")(function* (wrapped, context) {
        const { wrap } = yield* unlocked
        const [nonce, cipher] = [wrapped.subarray(0, nonceSize), wrapped.subarray(nonceSize)]
        return yield* Effect.mapError(aead.decrypt(wrap, cipher, { nonce, aad: encoder.encode(context) }), rejected)
      }),
      name: Effect.fn("Vault.name")(function* (text) {
        const { name } = yield* unlocked
        return yield* Effect.orDie(mac.sign(name, encoder.encode(text)))
      }),
      seal: Effect.fn("Vault.seal")(function* (plain, context) {
        const { seal: key } = yield* unlocked
        const nonce = yield* random.randomBytes(nonceSize)
        const cipher = yield* Effect.orDie(
          aead.encrypt(key, encoder.encode(Redacted.value(plain)), { nonce, aad: bind(context) })
        )
        return { version: 1, nonce: Base64.encode(nonce), cipher: Base64.encode(cipher) }
      }),
      open: Effect.fn("Vault.open")(function* (sealed, context) {
        const { seal: key } = yield* unlocked
        const nonce = yield* byteOf(sealed.nonce)
        const cipher = yield* byteOf(sealed.cipher)
        const plain = yield* Effect.mapError(aead.decrypt(key, cipher, { nonce, aad: bind(context) }), rejected)
        return Redacted.make(yield* Effect.try({ try: () => decoder.decode(plain), catch: rejected }))
      })
    })
  })
)
