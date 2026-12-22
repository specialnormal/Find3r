import { Context, Schema, type Effect, type Option, type Redacted } from "effect"

import { KeySourceName } from "@/shared/config/app.config"

export const KeyReason = {
  /** The place cannot be reached, e.g. the Keychain over SSH (-25308). */
  UNAVAILABLE: "unavailable",
  /** Something is there, but it is not a 32-byte key in base64 or hex. */
  INVALID: "invalid",
  /** `create` found a key already there, or the source cannot be written. */
  REFUSED: "refused"
} as const

export class KeyError extends Schema.TaggedError<KeyError>()("KeyError", {
  source: Schema.Enum(KeySourceName),
  reason: Schema.Enum(KeyReason),
  detail: Schema.String
}) {}

/**
 * Places a master key can live. It only reads and writes them. Which source wins, and when creating a key is
 * allowed, is decided in `vault.usecase.ts`.
 */
export interface KeySourceInterface {
  /** Sources this host supports, in order of preference. `env-file` and `env` come first when configured. */
  readonly supported: ReadonlyArray<KeySourceName>
  /** None when the source holds no key. An unset or missing environment entry is None; an unreadable one fails. */
  readonly read: (source: KeySourceName) => Effect.Effect<Option.Option<Redacted.Redacted<Uint8Array>>, KeyError>
  /** Generates 32 random bytes and stores them durably. Never replaces a key. `env` and `env-file` refuse. */
  readonly create: (source: KeySourceName) => Effect.Effect<Redacted.Redacted<Uint8Array>, KeyError>
}

export class KeySource extends Context.Service<KeySource, KeySourceInterface>()("find3r/KeySource") {}
